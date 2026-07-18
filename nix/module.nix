{ self, inputs, lib, ... }:

let
  # src/ is the runtime artifact: the extension is loaded by pi via jiti,
  # the CLI runs under node's native type stripping. No build, no node_modules.
  srcTree = ../src;
  skillTree = ../skills/spec-review;

  sharedModule = { pkgs, ... }: let
    p = self.packages.${pkgs.stdenv.hostPlatform.system};
  in {
    environment.systemPackages = [ p.lint-spec p.pi-orchestrator-setup ];
  };
in {
  perSystem = { pkgs, ... }: rec {
    packages = {
      lint-spec = pkgs.writeShellApplication {
        name = "lint-spec";
        runtimeInputs = [ pkgs.nodejs_24 ];
        text = ''
          exec node ${srcTree}/cli/lint-spec.ts "$@"
        '';
      };

      pi-orchestrator-setup = pkgs.writeShellScriptBin "pi-orchestrator-setup" ''
        mkdir -p "$HOME/.pi/agent/extensions" "$HOME/.pi/agent/skills"
        ln -sfn ${srcTree} "$HOME/.pi/agent/extensions/pi-orchestrator"
        ln -sfn ${skillTree} "$HOME/.pi/agent/skills/spec-review"
        echo "ok: linked extension  -> $HOME/.pi/agent/extensions/pi-orchestrator"
        echo "ok: linked skill      -> $HOME/.pi/agent/skills/spec-review"
      '';

      default = packages.lint-spec;
    };

    devShells.default = pkgs.mkShell {
      packages = [ pkgs.nodejs_24 pkgs.typescript ];
    };
  };

  flake.nixosModules.pi-orchestrator = sharedModule;
  flake.modules.darwin.pi-orchestrator = sharedModule;
}
