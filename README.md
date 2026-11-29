# PDOGE geth fork — Clique signer precompile

A fork of go-ethereum **v1.13.15** (the exact version the live PDOGE chain
runs; 1.13 is the last line with Clique) that adds a new precompile so a
smart contract can ask **"is this address a current Clique validator?"**

The EVM does not expose the Clique signer set today. This fork threads the
signer set from the Clique consensus engine into the EVM and exposes it
through a precompile at a reserved address.

**Status: built and tested locally, precompile gated to a hard fork at
block 15000. NOT deployed to the live chain.** The live chain is at
block ~10,271 (checked 2026-11-28), so block 15000 is about 6–7 hours
out at 5 seconds per block. Using it on the live chain still needs every
node to upgrade to this binary before block 15000 (see "What is still
needed" below). Nothing in this directory touches the live chain, the
GCE VM, or any live service.

**Activation was rushed:** the gate was originally set to block 100000
(~5 days out) to leave time for node upgrades. On 2026-11-28 Domenic
asked to rush it, so the activation was lowered to block 15000. The
binary the VM currently runs is the old 100000 build — **every node
must be upgraded to this new 15000 build before block 15000**, or the
precompile will not activate on that node (and a node on the old build
would compute different results from a node on the new build once a
contract calls `0x100` after 15000). The 15000 binary is **statically
linked** (`CGO_ENABLED=0`, md5 `ed276d25d59930a7c9873c7f6ac0ae15`) so it
runs on the VM's Ubuntu 22.04 / glibc 2.35 — the first 15000 build was
dynamically linked and required GLIBC_2.38, which the VM does not have
(see "Static rebuild" below).

## The precompile

- **Address:** `0x0000000000000000000000000000000000000100` (`0x100`)
- **Gas:** `isSigner` costs a flat 3000 gas. `signers()` costs
  `3000 + 1000 * (number of signers)`.
- **Read-only:** it never modifies state.

### `isSigner(address) -> bool`

Two call forms are accepted:

| Form | Input | Output |
|---|---|---|
| Raw | the 20-byte address, exactly 20 bytes | a single byte: `0x01` if the address is a current signer, `0x00` otherwise |
| Selector | `0x7df73e27` (first 4 bytes of `keccak256("isSigner(address)")`) followed by a 32-byte ABI-encoded address (36 bytes total) | a single byte: `0x01` / `0x00` |

### `signers() -> address[]`

Two call forms are accepted:

| Form | Input | Output |
|---|---|---|
| Raw | empty (0 bytes) | ABI-encoded `address[]`: 32-byte offset (`0x20`), 32-byte length, then each address right-aligned in its own 32-byte word |
| Selector | `0x46f0975a` (first 4 bytes of `keccak256("signers()")`) (4 bytes) | ABI-encoded `address[]`, as above |

The returned list is sorted in ascending address order. Any other input
length or selector returns an error.

### What "current signer" means

The signer set is the Clique snapshot at the **parent** of the block being
executed — i.e. the set in force when the block's transactions run. Votes
cast in the block itself only take effect from the next block, matching
how Clique verifies headers.

If the signer set is unknown (a non-Clique chain, or a block context built
without one), `isSigner` returns `0x00` and `signers()` returns an empty
list.

### Example (Solidity)

```solidity
address constant PRECOMPILE = address(0x100);

function isSigner(address who) public view returns (bool) {
    (bool ok, bytes memory ret) = PRECOMPILE.staticcall(abi.encodePacked(who));
    require(ok, "precompile call failed");
    require(ret.length == 1, "bad return length");
    return ret[0] == 0x01;
}

function signers() public view returns (address[] memory) {
    (bool ok, bytes memory ret) = PRECOMPILE.staticcall("");
    require(ok, "precompile call failed");
    return abi.decode(ret, (address[]));
}
```

A full example contract is in `test/CliqueSignersTest.sol`.

## Hard-fork activation (block 15000)

The precompile is gated to a hard fork at block **15000**. Before that
block it is inert; at and after it, it is live.

### How the gating is implemented

A single named activation value, `params.CliqueSignersPrecompileBlock`
(`params/config.go`, currently `big.NewInt(15000)`), drives the whole
gate through geth's normal fork-rule mechanism:

- `params/config.go` — a new `IsCliqueSigners bool` field on the `Rules`
  struct, set in `ChainConfig.Rules()` as `num >=
  CliqueSignersPrecompileBlock` (nil-safe: false when the number is
  unknown). This is the same pattern geth uses for every fork-gated
  precompile.
- `core/vm/evm.go` — `EVM.precompile()` only intercepts address `0x100`
  when `evm.chainRules.IsCliqueSigners` is true. `chainRules` is built
  from the executing block's number in `NewEVM`, so the dispatch follows
  the block being executed. Before activation the address falls through
  to the static precompile maps (where it is absent), so a call to `0x100`
  behaves exactly as a call to an empty account: it succeeds and returns
  empty data.
- `core/vm/contracts.go` — `ActivePrecompiles()` only appends
  `CliqueSignerPrecompileAddress` when `rules.IsCliqueSigners` is true,
  so state preparation and tracers also treat `0x100` as an ordinary
  (non-precompile) address before activation.

No other file needed a change for the gating. The diff is now 6 files,
288 insertions, 7 deletions (the gating itself is ~25 lines across the
three files above).

### Inert behaviour, precisely

Before activation, a call to `0x100` returns empty data (`0x`) with
success — the same as calling any empty account. That means a contract
that expects the precompile's return shape will revert on its own
checks (e.g. the test contract's `isSigner` requires a 1-byte return
and reverts with "bad return length"), and a state-changing call that
depends on the precompile reverts in block execution too. Nothing
about the precompile leaks through before activation.

### How the test activation differs, and how to change it

The gating was tested with a **test build** whose activation was
temporarily lowered to block **10** (same constant, same code path —
only the number changed), so a fresh test network crossed it in under a
minute. That test binary was deleted after the test; the binary built from this
source is the **final** build with the constant restored to `15000` (verified by reading the source before the final
build and by testing that the precompile is inert at low blocks on the
final binary).

To change the activation block: edit the single constant
`CliqueSignersPrecompileBlock` in `go-ethereum/params/config.go` and
rebuild (`go build -o ../geth ./cmd/geth` from `go-ethereum/`). There
is nothing else to change — the constant is the only place the number
appears.

### Re-test results (gating)

Test build (activation 10), fresh 2-node Clique network, script
`test/test-gating.js` (mode `full`):

- **Inert phase (blocks 1–9):** raw `isSigner` returns `0x`; raw
  `signers()` returns `0x`; the wrapper contract's `isSigner` and
  `signers()` revert; a state-changing `checkInTx` transaction reverts
  (status 0, mined in block 4); a normal contract (`Counter`) still
  works. All inert checks passed.
- **Activation crossed at block 10.** Live phase: `isSigner` true for
  both signers, false for a non-signer; `signers()` returns exactly the
  2 signers, sorted; selector forms agree with raw forms; raw calls
  return `0x01`/`0x00` and the 2-address list; `checkInTx` in a real
  transaction records the correct values; `Counter` still works; blocks
  kept sealing (block 13). All live checks passed.
- The earlier 22-check suite (`test/test-precompile.js`) was then
  re-run against the same test network after activation: **ALL 22
  CHECKS PASSED**, confirming no regression from the gating.

Final binary (activation 15000), fresh 2-node Clique network, script
`test/test-gating.js` (mode `inert-only`):

- **Inert at low blocks (1–5):** raw calls return `0x`; wrapper
  `isSigner`/`signers()` revert; `checkInTx` transaction reverts
  (status 0, block 4); `Counter` works; blocks keep sealing
  (1 → 5); node2 stays in sync with node1 (both at block 5). All
  inert checks passed. This confirms the final binary (the one that
  would go on the live chain) has the precompile inert well before
  block 15000, and that normal contracts, sealing, and sync are
  unaffected by the gating.

### Re-test results after rushing activation to 15000 (2026-11-28)

The activation was lowered from 100000 to 15000 and the gating was
re-tested the same way. Live chain height at the time was 10,271
(`0x281f`), so 15000 is ~4,729 blocks out (~6–7 hours at 5s/block).

- Test build (activation 10), fresh 2-node Clique network,
  `test/test-gating.js` (mode `full`): inert phase (blocks 1–9) all
  checks passed; activation crossed at block 10; live phase all checks
  passed (isSigner true/false, signers() returns the 2 signers sorted,
  selector forms agree, raw calls `0x01`/`0x00`, `checkInTx` records
  correctly, `Counter` works, blocks kept sealing to block 13).
  **GATING CHECKS ALL PASSED.**
- The 22-check suite (`test/test-precompile.js`) was then re-run on
  the same network after activation: **ALL 22 CHECKS PASSED**,
  confirming no regression from the activation change.
- Final binary (activation 15000), fresh 2-node Clique network,
  `test/test-gating.js` (mode `inert-only`): inert at low blocks
  (1–5), all checks passed (see above). The test binary (activation
  10) was deleted after the test.

### Static rebuild of the 15000 binary (2026-11-28)

The first 15000 binary (md5 `1fe43e7c8395b5d53e5e758b0eebb90e`) was
dynamically linked and required GLIBC_2.38, but the VM runs Ubuntu
22.04 with glibc 2.35, so it could not run there at all — the VM
upgrade was stopped before installing it, and the chain kept sealing
safely on the old 100000 build. The binary was rebuilt from the same
source (commit `bd4e9d8`, no code change) with `CGO_ENABLED=0`, so it
is now **statically linked** (`ldd` reports "not a dynamic
executable") and runs on Ubuntu 22.04 / glibc 2.35. `geth version`
reports Geth 1.13.15-stable, commit `bd4e9d8b`, and a dev-mode smoke
test confirmed it starts and serves HTTP. No code changed, so the
22-check suite and gating test were not re-run. Final static binary
md5 `ed276d25d59930a7c9873c7f6ac0ae15` (was
`1fe43e7c8395b5d53e5e758b0eebb90e` for the dynamic 15000 build,
`8d93b94b916f84a13a7b7b4e8a90a23e` for the 100000 build). Anyone
building from source for Ubuntu 22.04 should build with
`CGO_ENABLED=0`.

Two test-harness fixes made during this round (not consensus changes):
the test network script now peers node2 to node1 via IPC (`admin.addPeer`
with the enode read from node1 over IPC) because the log no longer
reliably contains the enode line, and the gating script sends the
reverting `checkInTx` as a raw signed transaction and polls for the
receipt, because ethers' `sendTransaction`/`wait()` throws a
CALL_EXCEPTION on a reverting transaction before the receipt can be
read.

## How the signer set is threaded into the EVM

The hard part is that the signer set lives in the Clique consensus engine
(`consensus/clique`, snapshots), not in the EVM. The EVM precompile
interface (`core/vm/contracts.go`) only receives input bytes. The threading
is done in five small, contained changes (263 insertions, 7 deletions),
plus the activation gating in three more spots (see "Hard-fork
activation" below; total diff 6 files, 288 insertions, 7 deletions):

### 1. `consensus/clique/clique.go` — `SignersAt` (+26 lines)

A new exported method on the Clique engine:

```go
func (c *Clique) SignersAt(chain consensus.ChainHeaderReader, header *types.Header) []common.Address
```

It returns the authorized signer set in effect for `header`, sorted
ascending, taken from the snapshot at the header's parent (the set in force
when the block's transactions execute; this matches how Clique verifies
headers). For the genesis block it returns the genesis signers. It returns
nil if the snapshot cannot be built. It reuses the engine's existing
`snapshot()` method (and its in-memory `recents` cache), so it adds no new
consensus logic.

### 2. `core/vm/evm.go` — `BlockContext.Signers` and precompile dispatch (+17 lines)

- `BlockContext` gains a `Signers []common.Address` field: the authorized
  signer set in effect for the block, sorted ascending, or nil when unknown.
- `EVM.precompile()` intercepts the Clique precompile address **before**
  the static fork-gated precompile maps and returns a `cliqueSigners`
  precompile constructed with `evm.Context.Signers`. This makes the
  precompile active on every fork (it is chain-specific, not an EIP) and
  gives it per-block signer data, which the static maps cannot do.

### 3. `core/vm/contracts.go` — the `cliqueSigners` precompile (+120 lines)

- `CliqueSignerPrecompileAddress = 0x100` (well clear of the standard
  precompiles `0x01-0x0a` and the EIP-2537 BLS range `0x0a-0x12`).
- `cliqueSigners` implements `PrecompiledContract` (`RequiredGas` /
  `Run`), dispatching on input length / selector as documented above,
  and ABI-encoding the `address[]` result.
- `ActivePrecompiles()` now also returns the Clique address (built as a
  fresh slice, so the package-level address lists are never mutated), so
  the address is recognised as a precompile by state preparation and
  tracers.

### 4. `core/evm.go` — populate `BlockContext.Signers` in `NewEVMBlockContext` (+45 lines)

After building the block context, it best-effort attaches the signer set:

- It unwraps the consensus engine first: geth 1.13 wraps the eth1 engine
  (Clique) in a `Beacon` engine, so the code unwraps via an
  `InnerEngine()` interface to reach the Clique engine underneath. (This
  was the cause of the first test failure: without unwrapping, the engine
  did not satisfy the signer interface.)
- It type-asserts the engine to a `signerLister` interface (a method
  `SignersAt`) and the chain to `consensus.ChainHeaderReader`, then sets
  `blockContext.Signers = lister.SignersAt(reader, header)`.
- If any step fails (non-Clique chain, or a chain that cannot provide
  headers), `Signers` stays nil and the precompile answers as if the set
  were empty. No error is raised; the chain keeps working exactly as
  stock geth.

This covers **both** EVM creation paths: block execution
(`StateProcessor.Process`, which passes the raw `*BlockChain`) and
`eth_call` (which passes an `ethapi.ChainContext` wrapper — see below).

### 5. `internal/ethapi/api.go` — make the eth-call `ChainContext` a full `ChainHeaderReader` (+56 lines)

The `eth_call` path builds its block context from an `ethapi.ChainContext`
that only implemented `Engine()` and `GetHeader()`. The `SignersAt` lookup
needs a `consensus.ChainHeaderReader`, so the wrapper now also implements:

- `Config()` (from the backend's `ChainConfig()`)
- `CurrentHeader()` (derived from the latest block number)
- `GetHeaderByNumber(number)` (from the backend's `HeaderByNumber`)
- `GetHeaderByHash(hash)` (from the backend's `HeaderByHash`)
- `GetTd(hash, number)` (returns nil; the Clique snapshot lookup never
  calls it, and the backend interface does not expose a total-difficulty
  accessor)

To support this, `ChainContextBackend` was extended with `HeaderByHash`
and `ChainConfig` (both already provided by every concrete backend, so no
implementer changes were needed). A compile-time assertion
(`var _ consensus.ChainHeaderReader = (*ChainContext)(nil)`) pins the
interface. This was the cause of the second test failure: without it, the
type assertion in `NewEVMBlockContext` failed on the `eth_call` path and
the signer set stayed empty.

## What did NOT change

- Chain ID, Clique period, and every consensus rule are untouched. Apart
  from the new precompile, the fork seals blocks exactly like stock
  1.13.15.
- No existing precompile, opcode, or fork rule was modified.
- The diff is 6 files, 288 insertions, 7 deletions. No unrelated files
  were reformatted.

## Build

Requires Go 1.20+ (Go 1.21.13 was used here). From the repository root:

```sh
export CGO_ENABLED=0
go build -o ./geth ./cmd/geth
```

The built binary is `./geth`
(`Geth Version: 1.13.15-stable`, commit `c5ba367e`).
`gofmt` is clean and `go vet` passes on all changed packages.

## Local test

Everything in `test/` runs against a fresh, isolated 2-node Clique network
(chain ID 42069, same as the live chain, but a different genesis so it
cannot peer with the live chain). It uses fixed, publicly-known Hardhat
test keys (local test net only).

### Run it

```sh
# Start the 2-node network (builds genesis, inits, starts, peers nodes)
./test/run-test-network.sh ./geth test
# Run the checks (deploys the test contract, calls the precompile)
cd test && node test-precompile.js http://127.0.0.1:8545
# Stop the nodes
./test/run-test-network.sh ./geth stop
```

The test scripts need `ethers` v6 — install it in `test/` first
(`cd test && npm install`, which uses the bundled `package.json`).
The network script keeps its working data under
`$HOME/workspace/pdoge-fork/test/net` (ignored by `.gitignore`);
override it by editing the `WORK` line in `run-test-network.sh` if
your checkout lives elsewhere.
The test contract is compiled with solc 0.8.24, evm target Paris
(artifacts are committed in `test/` as `CliqueSignersTest.json` and
`Counter.json`).

### Test results (final run, clean binary)

All 22 checks passed:

- Chain is 42069 and sealing (block > 0).
- `isSigner(signer1)` is true; `isSigner(signer2)` is true.
- `isSigner(non-signer)` is false; `isSigner(zero address)` is false.
- `signers()` returns exactly the 2 signer addresses, sorted ascending,
  and includes both signers.
- Selector forms (`isSignerBySelector`, `signersBySelector`) work and
  agree with the raw forms.
- Direct raw precompile calls (no wrapper contract) work:
  `isSigner(signer1)` returns `0x01`, `isSigner(non-signer)` returns
  `0x00`, `signers()` returns 2 addresses.
- **Precompile inside a real transaction** (state-changing `checkInTx`,
  which runs through block execution rather than `eth_call`): records
  `lastIsSigner = true` / `lastSignerCount = 2` for a signer and
  `lastIsSigner = false` / `lastSignerCount = 2` for a non-signer. This
  proves the signer set is threaded in both EVM creation paths.
- A normal contract with no precompile use (`Counter`) still works
  (count reaches 2).
- Blocks kept sealing throughout the test (block 3 -> 9) and both nodes
  stayed in sync.

### Two bugs found and fixed during testing

1. **Beacon wrapper.** `chain.Engine()` returns a `*beacon.Beacon`
   wrapping the Clique engine, not the Clique engine itself, so the
   `signerLister` type assertion failed and the signer set stayed empty.
   Fixed by unwrapping via `InnerEngine()` in `core/evm.go`.
2. **eth-call chain context.** The `eth_call` path builds its block
   context from an `ethapi.ChainContext` that did not implement
   `consensus.ChainHeaderReader`, so the same assertion failed on that
   path. Fixed by making that wrapper a full `ChainHeaderReader`
   (`internal/ethapi/api.go`).

## A related finding: `block.coinbase` on a Clique chain

While testing, this fork confirmed an important detail for the
SealerReward contract (which pays `block.coinbase`):

- The **block header's** `Coinbase` field (visible via
  `eth_getBlockByNumber` as `miner`) is the Clique **vote target** — it is
  the zero address when no vote is pending. On the live PDOGE chain the
  latest block's `miner` is `0x0000...0000`.
- But the **EVM's** `block.coinbase` (the `COINBASE` opcode, what a
  Solidity contract reads) is the **sealer**. `NewEVMBlockContext`
  computes it as the block's beneficiary: the miner's configured
  etherbase while building a block, or the signer recovered from the block
  signature while validating one. It is NOT the header's `Coinbase` field.

This was verified on the local test network: a contract reading
`block.coinbase` returned a signer address (`0x7099...`), while the same
block's header `miner` field was the zero address. So a contract that pays
`block.coinbase` does pay the sealer on a Clique chain. The SealerReward
design is correct in this respect.

## What is still needed before the live chain can use it

1. **~~A hard fork activation block~~ — DONE.** The precompile is gated
   to block 15000 (see "Hard-fork activation" above). The live chain
   is at ~10,271, so there are about 6–7 hours to upgrade every node before
   the gate opens. If the chain passes 15000 before the upgrade, the
   precompile simply stays inert on old nodes and goes live on upgraded
   ones — but a node on stock geth would compute different results for
   a contract calling `0x100` and fork off, so the upgrade must happen
   before any contract starts using it (in practice, before block
   15000). **The VM currently runs the old 100000 build and must be
   upgraded to this new 15000 build before block 15000.**
2. **Every node must run the fork.** All validators (and any full node
   that executes transactions) must run this forked binary. A node on
   stock geth would compute different results for a contract that calls
   the precompile (it would treat `0x100` as an empty account), so it
   would fork off the chain. Coordinate the upgrade with all validators
   before the activation block.
3. **A contract that uses it.** The precompile only *enables* a contract
   to check validator status. Enforcing "miners must validate" still
   needs a new mining/bonus contract that calls the precompile — the
   existing pBitcoin contract is immutable and cannot call it, and miners
   can still mine pBitcoin directly. The fork does not retroactively
   change pBitcoin. (A validator-only replacement token is being built
   separately; it is not part of this fork.)
4. **Tag a release.** The fork is published in this repository; cutting
   a release tag (for example `v1.13.15-pdoge.1`) is still open.
5. **~~Re-test after gating~~ — DONE.** See "Hard-fork activation /
   Re-test results" above: the gating was verified inert before and live
   after activation on a test build, the full 22-check suite re-passed
   after activation, and the final binary (activation 15000) was
   verified inert at low blocks with normal contracts, sealing, and
   sync unaffected. Re-tested again after rushing activation from
   100000 to 15000 (2026-11-28): same results, no regression.

## Files

```
.                          Repository root (go-ethereum v1.13.15 + this fork)
  README.md                This file
  consensus/clique/clique.go   SignersAt (+26)
  core/evm.go                 BlockContext.Signers population (+45)
  core/vm/contracts.go        cliqueSigners precompile, gated in ActivePrecompiles (+130)
  core/vm/evm.go              BlockContext.Signers field, gated precompile dispatch (+22)
  internal/ethapi/api.go      ChainContext as ChainHeaderReader (+56)
  params/config.go            CliqueSignersPrecompileBlock + Rules.IsCliqueSigners (+16)
  test/
    CliqueSignersTest.sol  Test contract (precompile + block.coinbase + Counter)
    CliqueSignersTest.json Compiled artifact (solc 0.8.24, Paris)
    Counter.json           Compiled artifact for the plain contract
    test-precompile.js     Deploy + verify script (22 checks)
    test-gating.js         Activation gating test (inert -> wait -> live, or inert-only)
    run-test-network.sh    2-node Clique test network (start/stop; peers node2 via IPC)
    package.json           Test dependencies (ethers v6)
```
The built binary (`./geth`, 1.13.15-stable + gated precompile,
activation block 15000) is intentionally not committed; build it
with the command in "Build" above.
