// Gating test for the Clique signer precompile (0x100) hard-fork activation.
//   node test-gating.js [rpcUrl] [activationBlock] [mode]
//   mode "full"      (default): inert checks while block < activation, wait
//                      for activation, then live checks.
//   mode "inert-only": inert checks + normal-contract + sealing checks only
//                      (no wait; for a binary whose activation is far away).
// Uses the signer1 test key (publicly-known Hardhat test key, local test net only).
// Expects the 2-node Clique test network to be running (see run-test-network.sh).
//
// Before activation the precompile must be INERT: a call to 0x100 behaves as
// a call to an empty account (empty return data), so the wrapper contract's
// isSigner/signers revert (they require a 1-byte / decodable return), and a
// state-changing checkInTx transaction reverts. After activation it must be
// LIVE: isSigner/signers return the correct values and checkInTx succeeds.
// A normal contract (Counter) must work in both phases.
import { readFile } from "node:fs/promises";
import { ethers } from "ethers";

const RPC_URL = process.argv[2] || "http://127.0.0.1:8545";
const ACTIVATION = parseInt(process.argv[3] || "10", 10);
const MODE = process.argv[4] || "full";
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // signer1 (test key)
const SIGNER1 = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const SIGNER2 = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const NON_SIGNER = "0x000000000000000000000000000000000000dEaD";
const PRECOMPILE = "0x0000000000000000000000000000000000000100";

let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail ? " — " + detail : ""}`);
  if (!cond) failures += 1;
}

async function expectRevert(label, fn) {
  try {
    await fn();
    check(label, false, "did not revert");
  } catch (e) {
    check(label, true, `reverted as expected (${(e.message || "").slice(0, 60)})`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const wallet = new ethers.Wallet(KEY, provider);
  const net = await provider.getNetwork();
  check("chain is 42069", net.chainId === 42069n, `got ${net.chainId}`);
  const startBlock = await provider.getBlockNumber();
  console.log("current block:", startBlock, "| activation block:", ACTIVATION, "| mode:", MODE);
  check("starting below activation (inert phase is testable)", startBlock < ACTIVATION, `block ${startBlock}, activation ${ACTIVATION}`);

  // --- Deploy the wrapper contract + Counter (used in both phases) ---
  const testArt = JSON.parse(await readFile("./CliqueSignersTest.json", "utf8"));
  const testFactory = new ethers.ContractFactory(testArt.abi, testArt.bytecode, wallet);
  const test = await testFactory.deploy();
  await test.waitForDeployment();
  const testAddr = await test.getAddress();
  console.log("CliqueSignersTest deployed:", testAddr);
  const counterArt = JSON.parse(await readFile("./Counter.json", "utf8"));
  const counterFactory = new ethers.ContractFactory(counterArt.abi, counterArt.bytecode, wallet);
  const counter = await counterFactory.deploy();
  await counter.waitForDeployment();
  console.log("Counter deployed:", await counter.getAddress());

  const blockNow = await provider.getBlockNumber();
  console.log("block after deploys:", blockNow);
  check("still below activation after deploys", blockNow < ACTIVATION, `block ${blockNow} >= ${ACTIVATION}`);

  // ================= INERT PHASE (block < activation) =================
  console.log("--- inert phase (precompile must behave as an empty account) ---");
  const rawIsSigner = await provider.call({ to: PRECOMPILE, data: SIGNER1 });
  check("raw isSigner(signer1) returns empty (0x)", rawIsSigner === "0x", `got ${rawIsSigner}`);
  const rawSigners = await provider.call({ to: PRECOMPILE, data: "0x" });
  check("raw signers() returns empty (0x)", rawSigners === "0x", `got ${rawSigners}`);
  await expectRevert("wrapper isSigner(signer1) reverts before activation", () => test.isSigner(SIGNER1));
  await expectRevert("wrapper signers() reverts before activation", () => test.signers());
  // State-changing call in a real transaction must revert (status 0).
  // Send a raw signed tx and poll for the receipt: ethers'
  // sendTransaction/wait() can throw a CALL_EXCEPTION on a reverting tx
  // before we can read the receipt, so bypass the preflight entirely.
  const fee = await provider.getFeeData();
  const signed = await wallet.signTransaction({
    to: testAddr,
    data: test.interface.encodeFunctionData("checkInTx", [SIGNER1]),
    gasLimit: 500000n,
    gasPrice: fee.gasPrice ?? 0n,
    nonce: await wallet.getNonce(),
    chainId: 42069,
  });
  const sentHash = await provider.broadcastTransaction(signed);
  let receipt = null;
  for (let i = 0; i < 30 && !receipt; i++) {
    receipt = await provider.getTransactionReceipt(sentHash.hash);
    if (!receipt) await sleep(2000);
  }
  check("checkInTx tx reverts before activation (status 0)", receipt !== null && receipt.status === 0, receipt ? `status ${receipt.status}, block ${receipt.blockNumber}` : "no receipt");
  // Normal contract still works while the precompile is inert.
  await (await counter.inc()).wait();
  check("Counter works while precompile is inert (count = 1)", (await counter.count()) === 1n);

  if (MODE === "inert-only") {
    const endBlock = await provider.getBlockNumber();
    check("blocks kept sealing during inert test", endBlock >= startBlock, `${startBlock} -> ${endBlock}`);
    console.log(failures === 0 ? "INERT CHECKS ALL PASSED" : `${failures} CHECK(S) FAILED`);
    process.exit(failures === 0 ? 0 : 1);
  }

  // ================= WAIT FOR ACTIVATION =================
  console.log(`--- waiting for activation (block >= ${ACTIVATION}) ---`);
  let waited = 0;
  while (true) {
    const b = await provider.getBlockNumber();
    if (b >= ACTIVATION) {
      console.log("activation reached at block", b);
      break;
    }
    if (waited > 600000) throw new Error(`timed out waiting for block ${ACTIVATION}`);
    await sleep(2000);
    waited += 2000;
  }

  // ================= LIVE PHASE (block >= activation) =================
  console.log("--- live phase (precompile must answer correctly) ---");
  check("isSigner(signer1) is true", (await test.isSigner(SIGNER1)) === true);
  check("isSigner(signer2) is true", (await test.isSigner(SIGNER2)) === true);
  check("isSigner(non-signer) is false", (await test.isSigner(NON_SIGNER)) === false);
  const signers = await test.signers();
  check("signers() returns 2 addresses", signers.length === 2, `got ${signers.length}`);
  check("signers() includes both signers", signers.map((s) => s.toLowerCase()).includes(SIGNER1.toLowerCase()) && signers.map((s) => s.toLowerCase()).includes(SIGNER2.toLowerCase()));
  check("isSignerBySelector(signer1) is true", (await test.isSignerBySelector(SIGNER1)) === true);
  check("signersBySelector() returns 2 addresses", (await test.signersBySelector()).length === 2);
  const rawLive = await provider.call({ to: PRECOMPILE, data: SIGNER1 });
  check("raw isSigner(signer1) = 0x01 after activation", rawLive === "0x01", `got ${rawLive}`);
  const rawSignersLive = await provider.call({ to: PRECOMPILE, data: "0x" });
  const decoded = ethers.AbiCoder.defaultAbiCoder().decode(["address[]"], rawSignersLive);
  check("raw signers() = 2 addresses after activation", decoded[0].length === 2, `got ${decoded[0].length}`);
  // State-changing call now succeeds in a real transaction.
  await (await test.checkInTx(SIGNER1)).wait();
  check("checkInTx(signer1) records lastIsSigner = true", (await test.lastIsSigner()) === true);
  check("checkInTx records lastSignerCount = 2", (await test.lastSignerCount()) === 2n);
  await (await test.checkInTx(NON_SIGNER)).wait();
  check("checkInTx(non-signer) records lastIsSigner = false", (await test.lastIsSigner()) === false);
  await (await counter.inc()).wait();
  check("Counter still works after activation (count = 2)", (await counter.count()) === 2n);
  const endBlock = await provider.getBlockNumber();
  check("blocks kept sealing through activation", endBlock >= ACTIVATION, `block ${endBlock}`);

  console.log(failures === 0 ? "GATING CHECKS ALL PASSED" : `${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
