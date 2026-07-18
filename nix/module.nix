{ self, inputs, lib, ... }:

let
  # src/ is the runtime artifact: the extension is loaded by pi via jiti,
  # the CLI runs under node's native type stripping. No build, no node_modules.
  srcTree = ../src;
  # Skills are split by harness: claude/ authors specs (frontier model),
  # pi-agent/ runs against local models. Each links into that harness's dir.
  claudeSkillsTree = ../skills/claude;
  piSkillsTree = ../skills/pi-agent;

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
        mkdir -p "$HOME/.pi/agent/extensions" "$HOME/.pi/agent/skills" "$HOME/.claude/skills"

        # Clear our own prior skill links before re-linking, so a skill that
        # moved between harnesses (e.g. pi -> claude) doesn't leave an orphan
        # in the old dir. Only links whose target points into a pi-orchestrator
        # store path (-claude/ or -pi-agent/) are removed — user-owned skills
        # and other tools' links are never touched.
        for dir in "$HOME/.pi/agent/skills" "$HOME/.claude/skills"; do
          for link in "$dir"/*; do
            if [ -L "$link" ]; then
              target="$(readlink "$link")"
              case "$target" in
                /nix/store/*-claude/*|/nix/store/*-pi-agent/*)
                  rm "$link" && echo "cleared prior link -> $link" ;;
              esac
            fi
          done
        done

        ln -sfn ${srcTree} "$HOME/.pi/agent/extensions/pi-orchestrator"
        echo "ok: linked extension     -> $HOME/.pi/agent/extensions/pi-orchestrator"

        # pi-agent skills (run against local models) -> pi's skills dir
        for skill in ${piSkillsTree}/*/; do
          name="$(basename "$skill")"
          ln -sfn "$skill" "$HOME/.pi/agent/skills/$name"
          echo "ok: linked pi skill      -> $HOME/.pi/agent/skills/$name"
        done

        # claude skills (frontier-model spec authoring) -> claude's skills dir
        for skill in ${claudeSkillsTree}/*/; do
          name="$(basename "$skill")"
          ln -sfn "$skill" "$HOME/.claude/skills/$name"
          echo "ok: linked claude skill  -> $HOME/.claude/skills/$name"
        done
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
