{ pkgs, ... }:

{
  languages.javascript = {
    enable = true;
    package = pkgs.nodejs_24;
    npm = {
      enable = true;
      install.enable = true;
    };
  };

  packages = with pkgs; [
    git
    eslint
    typescript
  ];

  scripts."lint:comments".exec = "npm run lint:comments";
  scripts."lint:comments:ratchet".exec = "npm run lint:comments:ratchet";

  enterShell = ''
    echo "LazyPi dev shell ready: node $(node -v), eslint $(eslint --version)"
  '';
}
