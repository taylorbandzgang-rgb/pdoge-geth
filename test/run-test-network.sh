#!/usr/bin/env bash
# Local 2-node Clique test network for the forked geth binary.
# Usage: ./run-test-network.sh <path-to-forked-geth> [test|stop]
#   test : (default) start 2 nodes, deploy the test contract, run checks, stop.
#   stop : stop any running test nodes.
# Uses fixed, publicly-known Hardhat test keys (local test net only).
# Chain ID 42069 (same as the live PDOGE chain) but a fresh genesis, so this
# network is isolated from the live chain.
set -u
GETH="${1:-$HOME/workspace/pdoge-fork/go-ethereum/build/bin/geth}"
MODE="${2:-test}"
WORK="$HOME/workspace/pdoge-fork/test/net"
SIGNER1=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
SIGNER2=0x70997970C51812dc3A010C7d01b50e0d17dc79C8
KEY1=ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
KEY2=59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d

stop_nodes() {
  # Kill by PID file only. Do NOT use pkill with a pattern here: the pattern
  # would match this script's own invoking shell and kill it.
  for f in "$WORK"/node*/geth.pid; do
    [ -f "$f" ] && kill "$(cat "$f")" 2>/dev/null
  done
  sleep 3
  echo "test nodes stopped"
}

if [ "$MODE" = "stop" ]; then
  stop_nodes
  exit 0
fi

# Stop any nodes from a previous run first (clean restart).
stop_nodes

# --- Build genesis (2 signers, period 5, pre-Shanghai) ---
mkdir -p "$WORK"
# extraData = 32B vanity (zeros) + signer addresses + 65B seal (zeros)
EXTRA="0x0000000000000000000000000000000000000000000000000000000000000000"
EXTRA="${EXTRA}f39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
EXTRA="${EXTRA}70997970C51812dc3A010C7d01b50e0d17dc79C8"
EXTRA="${EXTRA}000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"
cat > "$WORK/genesis.json" <<EOF
{
  "config": {
    "chainId": 42069,
    "homesteadBlock": 0,
    "eip150Block": 0,
    "eip155Block": 0,
    "eip158Block": 0,
    "byzantiumBlock": 0,
    "constantinopleBlock": 0,
    "petersburgBlock": 0,
    "istanbulBlock": 0,
    "berlinBlock": 0,
    "londonBlock": 0,
    "clique": { "period": 5, "epoch": 30000 }
  },
  "difficulty": "0x1",
  "gasLimit": "0x47b760",
  "extradata": "$EXTRA",
  "alloc": {
    "$SIGNER1": { "balance": "0x3635c9adc5dea00000" },
    "$SIGNER2": { "balance": "0x3635c9adc5dea00000" }
  }
}
EOF

# --- Init both nodes ---
for n in 1 2; do
  rm -rf "$WORK/node$n"
  "$GETH" --datadir "$WORK/node$n" init "$WORK/genesis.json" > /dev/null 2>&1
done

# --- Import signer keys ---
for n in 1 2; do
  KEY="KEY$n"
  printf '%s\n' "${!KEY}" > "$WORK/key$n.txt"
  echo "testpassword" > "$WORK/password.txt"
  "$GETH" --datadir "$WORK/node$n" account import --password "$WORK/password.txt" "$WORK/key$n.txt" > /dev/null 2>&1
done

# --- Start node1 (miner, signer 1) ---
"$GETH" --datadir "$WORK/node1" --networkid 42069 --port 30301 --http --http.addr 127.0.0.1 --http.port 8545 --http.api eth,net,web3,clique --authrpc.port 8551 --mine --miner.etherbase "$SIGNER1" --unlock "$SIGNER1" --password "$WORK/password.txt" --allow-insecure-unlock --nodiscover --verbosity 2 > "$WORK/node1.log" 2>&1 &
echo $! > "$WORK/node1/geth.pid"

# --- Start node2 (miner, signer 2), peered to node1 ---
sleep 3
# Get node1's enode via IPC (the log does not reliably contain it).
ENODE=$("$GETH" --datadir "$WORK/node1" attach --exec "admin.nodeInfo.enode" 2>/dev/null | tr -d '"' | sed 's/?discport=0//')
if [ -z "$ENODE" ]; then
  echo "WARN: could not read enode via IPC; node2 will not be peered"
fi
"$GETH" --datadir "$WORK/node2" --networkid 42069 --port 30302 --http --http.addr 127.0.0.1 --http.port 8546 --http.api eth,net,web3,clique --authrpc.port 8552 --mine --miner.etherbase "$SIGNER2" --unlock "$SIGNER2" --password "$WORK/password.txt" --allow-insecure-unlock --nodiscover ${ENODE:+--bootnodes "$ENODE"} --verbosity 2 > "$WORK/node2.log" 2>&1 &
echo $! > "$WORK/node2/geth.pid"

# Peer node2 to node1 explicitly (bootnodes alone are unreliable here).
if [ -n "$ENODE" ]; then
  sleep 2
  "$GETH" --datadir "$WORK/node2" attach --exec "admin.addPeer(\"$ENODE\")" > /dev/null 2>&1
  echo "node2 peered to node1"
fi

echo "nodes started (pids $(cat "$WORK/node1/geth.pid") $(cat "$WORK/node2/geth.pid"))"
echo "waiting for blocks to seal..."
for i in $(seq 1 30); do
  sleep 2
  BLOCK=$(curl -s -X POST -H 'Content-Type: application/json' --data '{"jsonrpc":"2.0","method":"eth_blockNumber","params":[],"id":1}' http://127.0.0.1:8545 | grep -o '0x[0-9a-f]*' | head -1)
  if [ -n "$BLOCK" ] && [ "$BLOCK" != "0x0" ]; then
    echo "chain sealing, block $BLOCK"
    break
  fi
done
echo "node1 RPC: http://127.0.0.1:8545  node2 RPC: http://127.0.0.1:8546"
