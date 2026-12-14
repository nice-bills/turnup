#!/usr/bin/env bash
# Download and install the official fnn v0.10.1 portable binary into ../../fnn-bin/fnn.
set -euo pipefail

VERSION="v0.10.1"
ASSET="fnn_v0.10.1-x86_64-linux-portable.tar.gz"
DOWNLOAD_URL="${FNN_DOWNLOAD_URL:-https://github.com/nervosnetwork/fiber/releases/download/${VERSION}/${ASSET}}"

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &>/dev/null && pwd)"
PKG_DIR="$(cd -- "${SCRIPT_DIR}/.." &>/dev/null && pwd)"
BIN_DIR="${FNN_BIN_DIR:-${PKG_DIR}/../../fnn-bin}"
TARGET="${BIN_DIR}/fnn"

mkdir -p "${BIN_DIR}"

if [[ "${FORCE_INSTALL:-0}" != "1" && -x "${TARGET}" ]]; then
  if "${TARGET}" --version 2>/dev/null | grep -q "0\.10\.1"; then
    echo "fnn v0.10.1 already installed at ${TARGET}"
    exit 0
  fi
fi

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

echo "Downloading ${ASSET} ..."
curl -fSL "${DOWNLOAD_URL}" -o "${TMP_DIR}/${ASSET}"
tar -xzf "${TMP_DIR}/${ASSET}" -C "${TMP_DIR}"

if [[ -f "${TMP_DIR}/fnn" ]]; then
  cp "${TMP_DIR}/fnn" "${TARGET}"
else
  FOUND="$(find "${TMP_DIR}" -type f -name fnn -perm -u+x | head -n 1 || true)"
  if [[ -z "${FOUND}" ]]; then
    echo "Could not find the fnn binary inside ${ASSET}" >&2
    exit 1
  fi
  cp "${FOUND}" "${TARGET}"
fi

chmod 0755 "${TARGET}"
echo "Installed fnn to ${TARGET}"
"${TARGET}" --version
