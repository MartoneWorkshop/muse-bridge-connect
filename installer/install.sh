#!/bin/sh
set -eu

# Instalador oficial de una línea de la Terminal INAGATE (estilo agy)
# Uso: curl -fsSL https://inagate.martoneworkshop.com/install.sh | sh

BASE_URL="${INAGATE_BASE_URL:-https://inagate.martoneworkshop.com}"
BASE_URL="${BASE_URL%/}"
INSTALL_DIR="${INAGATE_INSTALL_DIR:-$HOME/.inagate}"
BIN_DIR="${INAGATE_BIN_DIR:-$HOME/.local/bin}"
NODE_VERSION="${INAGATE_NODE_VERSION:-v22.14.0}"
SKIP_PATH="${INAGATE_SKIP_PATH:-0}"

say() {
  printf '%s\n' "$*" >&2
}

fail() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

http_get() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    fail "Se requiere curl o wget para descargar INAGATE."
  fi
}

detect_platform() {
  raw_os="$(uname -s 2>/dev/null || echo unknown)"
  raw_arch="$(uname -m 2>/dev/null || echo unknown)"
  case "$raw_os" in
    Linux|linux) PLATFORM_OS="linux" ;;
    Darwin|darwin) PLATFORM_OS="darwin" ;;
    *) fail "Sistema no soportado por install.sh: $raw_os (en Windows usá install.ps1)." ;;
  esac
  case "$raw_arch" in
    x86_64|amd64) PLATFORM_ARCH="x64" ;;
    arm64|aarch64) PLATFORM_ARCH="arm64" ;;
    *) fail "Arquitectura no soportada: $raw_arch" ;;
  esac
}

node_is_supported() {
  cand="$1"
  [ -x "$cand" ] || return 1
  "$cand" -e 'const m=Number((process.versions.node||"0").split(".")[0]); process.exit(m>=18?0:1)' >/dev/null 2>&1
}

ensure_node() {
  sys_node="$(command -v node 2>/dev/null || true)"
  if [ -n "$sys_node" ] && node_is_supported "$sys_node"; then
    NODE_BIN="$sys_node"
    return 0
  fi

  local_node="$INSTALL_DIR/runtime/node/bin/node"
  if node_is_supported "$local_node"; then
    NODE_BIN="$local_node"
    return 0
  fi

  say "-> Node.js >= 18 no encontrado en PATH; instalando runtime privado ($NODE_VERSION)..."
  node_archive="node-${NODE_VERSION}-${PLATFORM_OS}-${PLATFORM_ARCH}.tar.gz"
  node_url="https://nodejs.org/dist/${NODE_VERSION}/${node_archive}"
  node_tmp="$WORK_DIR/${node_archive}"
  http_get "$node_url" "$node_tmp"

  mkdir -p "$INSTALL_DIR/runtime"
  rt_tmp="$INSTALL_DIR/runtime/node.tmp.$$"
  rm -rf "$rt_tmp"
  mkdir -p "$rt_tmp"
  tar -xzf "$node_tmp" --strip-components=1 -C "$rt_tmp"
  rm -rf "$INSTALL_DIR/runtime/node.old.$$"
  if [ -d "$INSTALL_DIR/runtime/node" ]; then
    mv "$INSTALL_DIR/runtime/node" "$INSTALL_DIR/runtime/node.old.$$"
  fi
  mv "$rt_tmp" "$INSTALL_DIR/runtime/node"
  rm -rf "$INSTALL_DIR/runtime/node.old.$$"

  NODE_BIN="$INSTALL_DIR/runtime/node/bin/node"
  node_is_supported "$NODE_BIN" || fail "No se pudo verificar Node.js en $NODE_BIN"
}

add_to_shell_profiles() {
  [ "$SKIP_PATH" = "1" ] && return 0
  case ":${PATH:-}:" in
    *":${BIN_DIR}:"*) return 0 ;;
  esac

  export_line="export PATH=\"$BIN_DIR:\$PATH\""
  added_to=""
  for rc in "$HOME/.profile" "$HOME/.bashrc" "$HOME/.zshrc"; do
    if [ -f "$rc" ] || [ "$rc" = "$HOME/.profile" ]; then
      if [ -f "$rc" ] && grep -F "$BIN_DIR" "$rc" >/dev/null 2>&1; then
        continue
      fi
      {
        printf '\n# INAGATE CLI\n'
        printf '%s\n' "$export_line"
      } >> "$rc" 2>/dev/null || continue
      added_to="${added_to:+$added_to, }$rc"
    fi
  done
  if [ -n "$added_to" ]; then
    say "-> PATH actualizado en: $added_to"
    say "   (ejecutá 'export PATH=\"$BIN_DIR:\$PATH\"' o abrí una terminal nueva)"
  fi
}

command -v tar >/dev/null 2>&1 || fail "Se requiere 'tar' para extraer el paquete."
detect_platform

WORK_DIR="$(mktemp -d 2>/dev/null || mktemp -d -t inagate-inst)"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT INT TERM

say "==> Instalando Terminal INAGATE desde $BASE_URL ($PLATFORM_OS/$PLATFORM_ARCH)..."
ensure_node

MANIFEST_FILE="$WORK_DIR/latest.json"
http_get "${BASE_URL}/releases/latest.json" "$MANIFEST_FILE"

REL_META="$("$NODE_BIN" -e '
const fs = require("node:fs");
const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (!m.tar_url || !m.tar_sha256 || !m.version) process.exit(2);
process.stdout.write([m.version, m.tar_url, m.tar_sha256, m.built_at || ""].join("|"));
' "$MANIFEST_FILE")" || fail "Manifiesto /releases/latest.json inválido."

REL_VERSION="$(printf '%s' "$REL_META" | cut -d'|' -f1)"
REL_TAR_PATH="$(printf '%s' "$REL_META" | cut -d'|' -f2)"
REL_SHA256="$(printf '%s' "$REL_META" | cut -d'|' -f3)"
REL_BUILT_AT="$(printf '%s' "$REL_META" | cut -d'|' -f4)"

case "$REL_TAR_PATH" in
  http://*|https://*) TAR_URL="$REL_TAR_PATH" ;;
  *) TAR_URL="${BASE_URL}${REL_TAR_PATH}" ;;
esac

ARCHIVE_FILE="$WORK_DIR/inagate-latest.tar.gz"
say "-> Descargando INAGATE v${REL_VERSION}..."
http_get "$TAR_URL" "$ARCHIVE_FILE"

say "-> Verificando integridad SHA-256..."
"$NODE_BIN" -e '
const crypto = require("node:crypto");
const fs = require("node:fs");
const expected = String(process.argv[2]).toLowerCase();
const actual = crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex").toLowerCase();
if (actual !== expected) {
  console.error(`SHA-256 no coincide: esperado=${expected} obtenido=${actual}`);
  process.exit(1);
}
' "$ARCHIVE_FILE" "$REL_SHA256"

mkdir -p "$INSTALL_DIR" "$BIN_DIR"
APP_TMP="$INSTALL_DIR/app.tmp.$$"
rm -rf "$APP_TMP"
mkdir -p "$APP_TMP"
tar -xzf "$ARCHIVE_FILE" -C "$APP_TMP"

[ -f "$APP_TMP/bin/inagate.mjs" ] || fail "El paquete extraído no contiene bin/inagate.mjs"
chmod +x "$APP_TMP/bin/inagate.mjs" 2>/dev/null || true

rm -rf "$INSTALL_DIR/app.old.$$"
if [ -d "$INSTALL_DIR/app" ]; then
  mv "$INSTALL_DIR/app" "$INSTALL_DIR/app.old.$$"
fi
mv "$APP_TMP" "$INSTALL_DIR/app"
rm -rf "$INSTALL_DIR/app.old.$$"

"$NODE_BIN" -e '
const fs = require("node:fs");
const path = require("node:path");
const meta = {
  version: process.argv[2],
  sha256: String(process.argv[3] || "").toLowerCase(),
  built_at: process.argv[4] || null,
  installed_at: new Date().toISOString(),
  app_dir: path.join(process.argv[1], "app"),
};
fs.writeFileSync(path.join(process.argv[1], "installed-release.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");
' "$INSTALL_DIR" "$REL_VERSION" "$REL_SHA256" "$REL_BUILT_AT"

WRAPPER_BIN="$BIN_DIR/inagate"
cat > "$WRAPPER_BIN" <<EOF
#!/bin/sh
exec "$NODE_BIN" "$INSTALL_DIR/app/bin/inagate.mjs" "\$@"
EOF
chmod 0755 "$WRAPPER_BIN"
ln -sf "$WRAPPER_BIN" "$BIN_DIR/inagate-bridge-connect" 2>/dev/null || true

add_to_shell_profiles

INSTALLED_VER="$("$WRAPPER_BIN" --version 2>/dev/null || true)"
say ""
say "✓ INAGATE instalado correctamente (${INSTALLED_VER:-v$REL_VERSION})"
say "  Binario : $WRAPPER_BIN"
say "  App     : $INSTALL_DIR/app"
say "  Runtime : $NODE_BIN"
say ""
say "Comandos para empezar:"
say "  inagate login    # conectar cuenta con Device Flow"
say "  inagate          # abrir terminal INAGATE"
say "  inagate doctor   # diagnosticar conexión local"
