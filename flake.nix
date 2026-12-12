{
    description = "Pyright + declarative type functions development environment";

    # The channel tarball is used instead of the `github:` shorthand so that
    # locking does not depend on the GitHub API. `nix flake update` refreshes
    # the channel and records the exact revision in flake.lock.
    inputs.nixpkgs.url = "https://channels.nixos.org/nixos-unstable/nixexprs.tar.xz";

    outputs =
        { self, nixpkgs }:
        let
            systems = [
                "x86_64-linux"
                "aarch64-linux"
                "x86_64-darwin"
                "aarch64-darwin"
            ];
            forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
        in
        {
            devShells = forAllSystems (
                pkgs:
                let
                    nodejs = pkgs.nodejs_24;

                    # The repository pins the package manager with
                    # `packageManager` in package.json. Build the exact
                    # version from the published npm tarball so the shell
                    # does not depend on Corepack downloading it at first use.
                    pnpm = pkgs.stdenvNoCC.mkDerivation {
                        pname = "pnpm";
                        version = "11.21.0";

                        src = pkgs.fetchurl {
                            url = "https://registry.npmjs.org/pnpm/-/pnpm-11.21.0.tgz";
                            hash = "sha256-hyN9N+rbedxiagV26zpS0j1wQiwyOuXgD8BckfQyN4A=";
                        };

                        nativeBuildInputs = [ pkgs.makeWrapper ];

                        installPhase = ''
                            runHook preInstall

                            mkdir -p $out/libexec/pnpm $out/bin
                            cp -r . $out/libexec/pnpm

                            makeWrapper ${nodejs}/bin/node $out/bin/pnpm \
                                --add-flags "$out/libexec/pnpm/bin/pnpm.cjs" \
                                --prefix PATH : ${nodejs}/bin
                            makeWrapper ${nodejs}/bin/node $out/bin/pn \
                                --add-flags "$out/libexec/pnpm/bin/pnpm.cjs" \
                                --prefix PATH : ${nodejs}/bin
                            makeWrapper ${nodejs}/bin/node $out/bin/pnpx \
                                --add-flags "$out/libexec/pnpm/bin/pnpx.cjs" \
                                --prefix PATH : ${nodejs}/bin
                            makeWrapper ${nodejs}/bin/node $out/bin/pnx \
                                --add-flags "$out/libexec/pnpm/bin/pnpx.cjs" \
                                --prefix PATH : ${nodejs}/bin

                            runHook postInstall
                        '';

                        meta = {
                            description = "Fast, disk space efficient package manager (pinned to the repository's packageManager version)";
                            homepage = "https://pnpm.io";
                            license = pkgs.lib.licenses.mit;
                        };
                    };
                in
                {
                    default = pkgs.mkShell {
                        packages = [
                            nodejs
                            pnpm
                            # DeclarativeTypeFunctions prototype (sibling
                            # workspace): Python 3.15 + uv, as required by its
                            # .python-version and uv.lock.
                            pkgs.python315
                            pkgs.uv
                            pkgs.git
                        ];

                        shellHook = ''
                            # Only print the summary for interactive shells so
                            # `nix develop --command ...` stays quiet.
                            if [[ $- == *i* ]]; then
                                echo "pyright dev shell"
                                echo "  node   $(node --version)"
                                echo "  pnpm   $(pnpm --version)  (pinned by package.json)"
                                echo "  python $(python3.15 --version 2>/dev/null || true)"
                                echo "  uv     $(uv --version 2>/dev/null || true)"
                            fi
                        '';
                    };
                }
            );
        };
}
