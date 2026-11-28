// Deploy + verify the Clique signer precompile (0x100) on the local test net.
//   node test-precompile.js [rpcUrl]
// Uses the signer1 test key (publicly-known Hardhat test key, local test net only).
// Expects the 2-node Clique test network to be running (see run-test-network.sh).
import { readFile } from "node:fs/promises";
import { ethers } from "ethers";

const RPC_URL = process.argv[2] || "http://127.0.0.1:8545";
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // signer1 (test key)
const SIGNER1 = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const SIGNER2 = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const NON_SIGNER = "0x000000000000000000000000000000000000dEaD";

let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail ? " — " + detail : ""}`);
  if (!cond) failures += 1;
}

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const wallet = new ethers.Wallet(KEY, provider);
  const net = await provider.getNetwork();
  check("chain is 42069", net.chainId === 42069n, `got ${net.chainId}`);
  const block = await provider.getBlockNumber();
  console.log("current block:", block);
  check("chain is sealing (block > 0)", block > 0);

  // --- Deploy CliqueSignersTest ---
  const testArt = JSON.parse(await readFile("./CliqueSignersTest.json", "utf8"));
  const testFactory = new ethers.ContractFactory(testArt.abi, testArt.bytecode, wallet);
  const test = await testFactory.deploy();
  await test.waitForDeployment();
  const testAddr = await test.getAddress();
  console.log("CliqueSignersTest deployed:", testAddr);

  // --- isSigner (raw form) ---
  check("isSigner(signer1) is true", (await test.isSigner(SIGNER1)) === true);
  check("isSigner(signer2) is true", (await test.isSigner(SIGNER2)) === true);
  check("isSigner(non-signer) is false", (await test.isSigner(NON_SIGNER)) === false);
  check("isSigner(zero address) is false", (await test.isSigner(ethers.ZeroAddress)) === false);

  // --- signers (raw form) ---
  const signers = await test.signers();
  console.log("signers():", signers);
  check("signers() returns 2 addresses", signers.length === 2, `got ${signers.length}`);
  check("signers() includes signer1", signers.map((s) => s.toLowerCase()).includes(SIGNER1.toLowerCase()));
  check("signers() includes signer2", signers.map((s) => s.toLowerCase()).includes(SIGNER2.toLowerCase()));
  check(
    "signers() is sorted ascending",
    signers[0].toLowerCase() < signers[1].toLowerCase(),
    `${signers[0]} vs ${signers[1]}`
  );

  // --- isSigner / signers (selector form) ---
  check("isSignerBySelector(signer1) is true", (await test.isSignerBySelector(SIGNER1)) === true);
  check("isSignerBySelector(non-signer) is false", (await test.isSignerBySelector(NON_SIGNER)) === false);
  const signers2 = await test.signersBySelector();
  check("signersBySelector() returns 2 addresses", signers2.length === 2, `got ${signers2.length}`);
  check(
    "selector and raw signers() agree",
    signers2.map((s) => s.toLowerCase()).join(",") === signers.map((s) => s.toLowerCase()).join(",")
  );

  // --- Direct raw precompile call (no wrapper contract) ---
  const rawIsSigner = await provider.call({
    to: "0x0000000000000000000000000000000000000100",
    data: SIGNER1,
  });
  check("raw precompile call isSigner(signer1) = 0x01", rawIsSigner === "0x01", `got ${rawIsSigner}`);
  const rawIsNot = await provider.call({
    to: "0x0000000000000000000000000000000000000100",
    data: NON_SIGNER,
  });
  check("raw precompile call isSigner(non-signer) = 0x00", rawIsNot === "0x00", `got ${rawIsNot}`);
  const rawSigners = await provider.call({
    to: "0x0000000000000000000000000000000000000100",
    data: "0x",
  });
  const decoded = ethers.AbiCoder.defaultAbiCoder().decode(["address[]"], rawSigners);
  check("raw precompile call signers() = 2 addresses", decoded[0].length === 2, `got ${decoded[0].length}`);

  // --- block.coinbase as the EVM sees it (should be the sealer) ---
  // Note: the block HEADER's miner field is the Clique vote target (usually
  // zero), but the EVM's block.coinbase is the beneficiary/sealer. This
  // matters because SealerReward pays block.coinbase.
  const cb = await test.coinbase();
  console.log("block.coinbase (EVM):", cb);
  check(
    "block.coinbase is a signer (the sealer)",
    cb.toLowerCase() === SIGNER1.toLowerCase() || cb.toLowerCase() === SIGNER2.toLowerCase(),
    `got ${cb}`
  );

  // --- Precompile inside a real transaction (block execution, not eth_call) ---
  // checkInTx is state-changing, so it runs through StateProcessor.Process
  // (the raw BlockChain as chain) rather than the eth_call path. This proves
  // the signer set is threaded in both EVM creation paths.
  await (await test.checkInTx(SIGNER1)).wait();
  check("checkInTx(signer1) records lastIsSigner = true", (await test.lastIsSigner()) === true);
  check("checkInTx records lastSignerCount = 2", (await test.lastSignerCount()) === 2n);
  await (await test.checkInTx(NON_SIGNER)).wait();
  check("checkInTx(non-signer) records lastIsSigner = false", (await test.lastIsSigner()) === false);
  check("checkInTx still records lastSignerCount = 2", (await test.lastSignerCount()) === 2n);

  // --- Normal contract still works (no precompile use) ---
  const counterArt = JSON.parse(await readFile("./Counter.json", "utf8"));
  const counterFactory = new ethers.ContractFactory(counterArt.abi, counterArt.bytecode, wallet);
  const counter = await counterFactory.deploy();
  await counter.waitForDeployment();
  console.log("Counter deployed:", await counter.getAddress());
  await (await counter.inc()).wait();
  await (await counter.inc()).wait();
  check("normal contract works (Counter = 2)", (await counter.count()) === 2n, `got ${await counter.count()}`);

  // --- Blocks keep sealing after the calls ---
  const blockAfter = await provider.getBlockNumber();
  check("blocks kept sealing during the test", blockAfter >= block, `${block} -> ${blockAfter}`);

  console.log(failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
