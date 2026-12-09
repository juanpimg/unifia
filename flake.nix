{
  description = "Unifia - unified local web hub for OpenCode and dsh sessions";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
      version = (builtins.fromTOML (builtins.readFile ./Cargo.toml)).package.version;
    in
    {
      packages = forAllSystems (pkgs: {
        default = pkgs.rustPlatform.buildRustPackage {
          pname = "unifia";
          inherit version;
          src = ./.;
          cargoLock.lockFile = ./Cargo.lock;
          meta = {
            description = "Unified local web hub for OpenCode and dsh sessions";
            homepage = "https://github.com/juanpimg/unifia";
            license = pkgs.lib.licenses.mit;
            mainProgram = "unifia";
            platforms = systems;
          };
        };
      });
    };
}
