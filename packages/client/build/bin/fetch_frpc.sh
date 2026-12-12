#!/bin/bash

set -euo pipefail

ARCH="${1:?expected amd64 or arm64}"
REPO="fatedier/frp"
OUTPUT_DIR="${OUTPUT_DIR:-dist/frp}"
TMP_DIR="${OUTPUT_DIR}/.${ARCH}"
CACHE_DIR="${FRP_CACHE_DIR:-build/tools/frp}"

fail() {
  echo "Error: $1" >&2
  exit 1
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
    return
  fi

  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
    return
  fi

  fail "sha256sum or shasum is required"
}

# Release builds share FRPS's pins. The simulator build context contains only
# packages/client, so Compose passes the same three values as build arguments.
pins="$(dirname "$0")/../../../../prod.env"
if [[ -f "$pins" ]]; then
  while IFS='=' read -r key value; do
    case "$key" in
      FRP_VERSION|FRP_LINUX_AMD64_SHA256|FRP_LINUX_ARM64_SHA256) printf -v "$key" '%s' "$value" ;;
    esac
  done < "$pins"
fi

DOWNLOAD_VERSION="${FRP_VERSION:?missing FRP_VERSION}"
case "$ARCH" in
  amd64) expected_sha256="${FRP_LINUX_AMD64_SHA256:?missing amd64 FRP digest}" ;;
  arm64) expected_sha256="${FRP_LINUX_ARM64_SHA256:?missing arm64 FRP digest}" ;;
  *) fail "unsupported frpc architecture: $ARCH" ;;
esac

for tool in curl tar; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is required"
done

ensure_verified_archive() {
  local archive_path="$1"
  local expected_sha256="$2"

  if [[ -f "$archive_path" ]]; then
    if [[ "$(sha256_file "$archive_path")" == "$expected_sha256" ]]; then
      echo "Using cached $(basename "$archive_path")"
      return
    fi

    echo "Cached $(basename "$archive_path") checksum mismatch; re-downloading" >&2
    rm -f "$archive_path"
  fi

  echo "Downloading $(basename "${DOWNLOAD_URL}")"
  curl -fsSL "${DOWNLOAD_URL}" -o "$archive_path"

  if [[ "$(sha256_file "$archive_path")" != "$expected_sha256" ]]; then
    rm -f "$archive_path"
    fail "checksum mismatch for $(basename "${DOWNLOAD_URL}")"
  fi
}

# GitHub Download URL
DOWNLOAD_URL="https://github.com/${REPO}/releases/download/v${DOWNLOAD_VERSION}/frp_${DOWNLOAD_VERSION}_linux_${ARCH}.tar.gz"
ARCHIVE_PATH="${CACHE_DIR}/$(basename "${DOWNLOAD_URL}")"

# Create output directory
rm -rf "$TMP_DIR"
mkdir -p "$OUTPUT_DIR" "$TMP_DIR" "$CACHE_DIR"
trap 'rm -rf "$TMP_DIR"' EXIT HUP INT TERM

ensure_verified_archive "$ARCHIVE_PATH" "$expected_sha256"

tar zxvf "$ARCHIVE_PATH" -C "${TMP_DIR}" --strip-components=1 "frp_${DOWNLOAD_VERSION}_linux_${ARCH}/frpc"

if [[ ! -f "${TMP_DIR}/frpc" ]]; then
  fail "frpc missing from $(basename "${DOWNLOAD_URL}")"
fi

chmod +x "${TMP_DIR}/frpc"
if command -v xattr >/dev/null 2>&1; then
  xattr -c "${TMP_DIR}/frpc"
fi

mv -v "${TMP_DIR}/frpc" "${OUTPUT_DIR}/frpc_${ARCH}"
rm -rf "$TMP_DIR"
trap - EXIT HUP INT TERM
echo "Download completed"
