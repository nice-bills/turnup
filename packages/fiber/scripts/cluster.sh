#!/usr/bin/env bash
# Manage a local 5-node fnn v0.10.1 cluster (hub, host, alice, bob, charlie)
# connected to CKB Testnet.
#
# Usage: cluster.sh <init|start|stop|restart|status>
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &>/dev/null && pwd)"
PKG_DIR="$(cd -- "${SCRIPT_DIR}/.." &>/dev/null && pwd)"
ROOT_DIR="$(cd -- "${PKG_DIR}/../.." &>/dev/null && pwd)"

FNN_BIN="${FNN_BIN:-${ROOT_DIR}/fnn-bin/fnn}"
DATA_DIR="${TURNUP_FNN_DATA_DIR:-${ROOT_DIR}/data/fnn}"
CKB_RPC_URL="${CKB_RPC_URL:-https://testnet.ckbapp.dev/}"
AUTO_ACCEPT_CKB="${TURNUP_AUTO_ACCEPT_CKB:-500}"
AUTO_ACCEPT_SHANNONS=$((AUTO_ACCEPT_CKB * 100000000))
export FIBER_SECRET_KEY_PASSWORD="${FIBER_SECRET_KEY_PASSWORD:-turnup-local-dev-password}"

NODE_IDS=(hub host alice bob charlie)
# RPC ports 18227..18231, P2P ports 18232..18236 (disjoint, no overlap).
RPC_PORTS=(18227 18228 18229 18230 18231)
P2P_PORTS=(18232 18233 18234 18235 18236)

node_dir() {
  echo "${DATA_DIR}/$1"
}

write_config() {
  local id="$1"
  local rpc_port="$2"
  local p2p_port="$3"
  local dir
  dir="$(node_dir "${id}")"

  cat > "${dir}/config.yml" <<EOF
fiber:
  listening_addr: "/ip4/127.0.0.1/tcp/${p2p_port}"
  announce_listening_addr: true
  announce_private_addr: true
  bootnode_addrs: []
  announced_addrs:
    - "/ip4/127.0.0.1/tcp/${p2p_port}"
  auto_announce_node: true
  announced_node_name: "${id}"
  chain: testnet
  open_channel_auto_accept_min_ckb_funding_amount: 10000000000
  auto_accept_channel_ckb_funding_amount: ${AUTO_ACCEPT_SHANNONS}
  tlc_expiry_delta: 14400000
  scripts:
    - name: FundingLock
      script:
        code_hash: 0x6c67887fe201ee0c7853f1682c0b77c0e6214044c156c7558269390a8afa6d7c
        hash_type: type
        args: 0x
      cell_deps:
        - type_id:
            code_hash: 0x00000000000000000000000000000000000000000000000000545950455f4944
            hash_type: type
            args: 0x3cb7c0304fe53f75bb5727e2484d0beae4bd99d979813c6fc97c3cca569f10f6
        - cell_dep:
            out_point:
              tx_hash: 0x12c569a258dd9c5bd99f632bb8314b1263b90921ba31496467580d6b79dd14a7
              index: 0x0
            dep_type: code
    - name: CommitmentLock
      script:
        code_hash: 0x740dee83f87c6f309824d8fd3fbdd3c8380ee6fc9acc90b1a748438afcdf81d8
        hash_type: type
        args: 0x
      cell_deps:
        - type_id:
            code_hash: 0x00000000000000000000000000000000000000000000000000545950455f4944
            hash_type: type
            args: 0xf7e458887495cf70dd30d1543cad47dc1dfe9d874177bf19291e4db478d5751b
        - cell_dep:
            out_point:
              tx_hash: 0x12c569a258dd9c5bd99f632bb8314b1263b90921ba31496467580d6b79dd14a7
              index: 0x0
            dep_type: code
rpc:
  listening_addr: "127.0.0.1:${rpc_port}"
ckb:
  rpc_url: "${CKB_RPC_URL}"
services:
  - fiber
  - rpc
  - ckb
EOF
}

generate_keys() {
  local dir="$1"
  mkdir -p "${dir}/fiber" "${dir}/ckb"

  if [[ ! -f "${dir}/fiber/sk" ]]; then
    node -e "process.stdout.write(require('node:crypto').randomBytes(32))" > "${dir}/fiber/sk"
    chmod 0400 "${dir}/fiber/sk"
  fi
  if [[ ! -f "${dir}/ckb/key" ]]; then
    node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))" > "${dir}/ckb/key"
    # fnn migrates the plaintext CKB key to an encrypted file on first start.
    chmod 0600 "${dir}/ckb/key"
  fi
}

init_cluster() {
  mkdir -p "${DATA_DIR}"
  for i in "${!NODE_IDS[@]}"; do
    local id="${NODE_IDS[$i]}"
    local rpc_port="${RPC_PORTS[$i]}"
    local p2p_port="${P2P_PORTS[$i]}"
    local dir
    dir="$(node_dir "${id}")"
    mkdir -p "${dir}"
    generate_keys "${dir}"
    write_config "${id}" "${rpc_port}" "${p2p_port}"
  done
  echo "Initialized 5-node fnn cluster configs in ${DATA_DIR}"
}

rpc_url_for() {
  local id="$1"
  for i in "${!NODE_IDS[@]}"; do
    if [[ "${NODE_IDS[$i]}" == "${id}" ]]; then
      echo "http://127.0.0.1:${RPC_PORTS[$i]}"
      return 0
    fi
  done
  return 1
}

rpc_node_info() {
  local url="$1"
  curl -sf --max-time 2 \
    -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"node_info","params":[]}' \
    "${url}" 2>/dev/null
}

is_running() {
  local pidfile="$1"
  if [[ -f "${pidfile}" ]]; then
    local pid
    pid="$(cat "${pidfile}" 2>/dev/null || true)"
    if [[ -n "${pid}" ]] && kill -0 "${pid}" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

start_cluster() {
  if [[ ! -x "${FNN_BIN}" ]]; then
    echo "fnn binary not found at ${FNN_BIN}. Run: bash ${SCRIPT_DIR}/install-fnn.sh" >&2
    exit 1
  fi

  init_cluster

  for i in "${!NODE_IDS[@]}"; do
    local id="${NODE_IDS[$i]}"
    local dir
    dir="$(node_dir "${id}")"
    local pidfile="${dir}/node.pid"

    if is_running "${pidfile}"; then
      echo "${id}: already running (pid $(cat "${pidfile}"))"
      continue
    fi

    nohup "${FNN_BIN}" -d "${dir}" -c "${dir}/config.yml" \
      >> "${dir}/node.log" 2>&1 &
    local pid=$!
    echo "${pid}" > "${pidfile}"
    echo "${id}: started (pid ${pid})"
  done

  local failed=0
  for i in "${!NODE_IDS[@]}"; do
    local id="${NODE_IDS[$i]}"
    local dir
    dir="$(node_dir "${id}")"
    local pidfile="${dir}/node.pid"
    local url
    url="$(rpc_url_for "${id}")"
    local ready=0

    for _ in $(seq 1 80); do
      if rpc_node_info "${url}" >/dev/null; then
        ready=1
        break
      fi
      if ! is_running "${pidfile}"; then
        echo "${id}: process exited during startup" >&2
        tail -n 25 "${dir}/node.log" >&2 || true
        failed=1
        break
      fi
      sleep 0.5
    done

    if [[ "${ready}" == "1" ]]; then
      echo "${id}: RPC ready at ${url}"
    elif [[ "${failed}" == "0" ]]; then
      echo "${id}: timed out waiting for RPC at ${url}" >&2
      tail -n 25 "${dir}/node.log" >&2 || true
      failed=1
    fi
  done

  if [[ "${failed}" != "0" ]]; then
    exit 1
  fi
  echo "Cluster is up (RPC 18227..18231, P2P 18232..18236). Next: node ${SCRIPT_DIR}/setup-channels.mjs"
}

stop_cluster() {
  for id in "${NODE_IDS[@]}"; do
    local dir
    dir="$(node_dir "${id}")"
    local pidfile="${dir}/node.pid"
    if [[ ! -f "${pidfile}" ]]; then
      echo "${id}: stopped"
      continue
    fi
    local pid
    pid="$(cat "${pidfile}" 2>/dev/null || true)"
    if [[ -n "${pid}" ]] && kill -0 "${pid}" 2>/dev/null; then
      kill "${pid}" 2>/dev/null || true
      for _ in $(seq 1 40); do
        if ! kill -0 "${pid}" 2>/dev/null; then
          break
        fi
        sleep 0.25
      done
      if kill -0 "${pid}" 2>/dev/null; then
        kill -9 "${pid}" 2>/dev/null || true
      fi
      echo "${id}: stopped (pid ${pid})"
    else
      echo "${id}: stopped"
    fi
    rm -f "${pidfile}"
  done
}

status_cluster() {
  for i in "${!NODE_IDS[@]}"; do
    local id="${NODE_IDS[$i]}"
    local dir
    dir="$(node_dir "${id}")"
    local pidfile="${dir}/node.pid"
    local url
    url="$(rpc_url_for "${id}")"
    local p2p_port="${P2P_PORTS[$i]}"

    if is_running "${pidfile}"; then
      local pid
      pid="$(cat "${pidfile}")"
      local info
      info="$(rpc_node_info "${url}" || true)"
      local pubkey=""
      if [[ -n "${info}" ]]; then
        pubkey="$(printf '%s' "${info}" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{const j=JSON.parse(d);process.stdout.write(String(j.result?.pubkey||''))}catch{}})" 2>/dev/null || true)"
      fi
      echo "${id}: running pid=${pid} rpc=${url} p2p=${p2p_port} pubkey=${pubkey:-unavailable}"
    else
      echo "${id}: stopped rpc=${url} p2p=${p2p_port}"
    fi
  done
}

usage() {
  echo "Usage: $0 <init|start|stop|restart|status>"
}

cmd="${1:-}"
case "${cmd}" in
  init)
    init_cluster
    ;;
  start)
    start_cluster
    ;;
  stop)
    stop_cluster
    ;;
  restart)
    stop_cluster
    start_cluster
    ;;
  status)
    status_cluster
    ;;
  *)
    usage
    exit 1
    ;;
esac
