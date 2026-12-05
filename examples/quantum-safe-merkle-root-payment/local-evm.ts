import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import {
  Contract,
  ContractFactory,
  Interface,
  JsonRpcProvider,
  ZeroHash,
  hexlify,
  type InterfaceAbi,
} from "ethers";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import {
  buildSpendProof,
  encodeSpendMessage,
  hashPublicKey,
  MerkleTree,
  type ScriptLeaf,
  createTimelockLeaf,
  createHsmAttestedLeaf,
  hashScriptLeaf,
} from "../../modules/p2mr/src/index";
import { CordaP2MRAdapter } from "../../modules/protocols/corda/src/p2mr-adapter";
import { FabricP2MRAdapter } from "../../modules/protocols/fabric/src/p2mr-adapter";
import {
  BesuP2MRAdapter,
  BesuSpendAuthority,
} from "../../modules/protocols/besu/src/p2mr-adapter";
import vector from "./vector-v2.json";

const solidity = "contracts/solidity";

function artifact(name: string) {
  return JSON.parse(
    readFileSync(`${solidity}/out/${name}.sol/${name}.json`, "utf8"),
  ) as {
    abi: InterfaceAbi;
    bytecode: { object: string };
  };
}

async function main() {
  execFileSync(
    "forge",
    [
      "build",
      "src/P2MRRegistryV1.sol",
      "lib/openzeppelin-contracts/contracts/proxy/ERC1967/ERC1967Proxy.sol",
    ],
    {
      cwd: solidity,
      stdio: "inherit",
    },
  );
  const evm = spawn(
    "anvil",
    [
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--chain-id",
      String(vector.chainId),
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  let provider: JsonRpcProvider | undefined;
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Anvil startup timed out")),
        15000,
      );
      const lines = createInterface({ input: evm.stdout });
      lines.on("line", (line: string) => {
        const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(line)?.[1];
        if (port) {
          clearTimeout(timer);
          resolve(`http://127.0.0.1:${port}`);
        }
      });
      evm.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      evm.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Anvil exited (${code})`));
      });
    });
    provider = new JsonRpcProvider(url, undefined, { cacheTimeout: -1 });
    provider.pollingInterval = 50;
    const relayer = await provider.getSigner(0);
    const implementation = artifact("P2MRRegistryV1");
    const factory = new ContractFactory(
      implementation.abi,
      implementation.bytecode.object,
      relayer,
    );
    const impl = await factory.deploy();
    await impl.waitForDeployment();
    const proxy = artifact("ERC1967Proxy");
    const init = new Interface(implementation.abi).encodeFunctionData(
      "initialize",
      [await relayer.getAddress()],
    );
    const deployment = await new ContractFactory(
      proxy.abi,
      proxy.bytecode.object,
      relayer,
    ).deploy(await impl.getAddress(), init);
    await deployment.waitForDeployment();
    const registryAddress = await deployment.getAddress();
    assert.equal(registryAddress, vector.registry);
    const registry = new Contract(registryAddress, implementation.abi, relayer);
    const verifier = await provider.getSigner(1);
    const role = String(await registry.getFunction("VERIFIER_ROLE")());
    const registration = (await registry.getFunction("grantRole")(
      role,
      await verifier.getAddress(),
    )) as import("ethers").TransactionResponse;
    await registration.wait();
    const authority = new BesuSpendAuthority(verifier, registryAddress);
    const besu = new BesuP2MRAdapter(
      relayer,
      { contractAddress: registryAddress },
      authority,
    );
    // These two local fixtures represent the same output for the policy comparison.
    const fabric = new FabricP2MRAdapter({ spendDomain: vector.domain });
    const corda = new CordaP2MRAdapter({ spendDomain: vector.domain });
    const tree = new MerkleTree(vector.leaves as ScriptLeaf[]);
    assert.equal(tree.root, vector.root);
    assert.deepEqual(
      tree.getProof(0).map((node) => node.hash),
      vector.siblings,
    );
    await besu.createOutputWithId(
      vector.outputId,
      tree.root,
      BigInt(vector.value),
    );
    await fabric.createOutputWithId(
      vector.outputId,
      tree.root,
      BigInt(vector.value),
    );
    await corda.createOutputWithId(
      vector.outputId,
      tree.root,
      BigInt(vector.value),
    );
    const message = encodeSpendMessage({
      ...vector,
      merkleRoot: tree.root,
      value: BigInt(vector.value),
    });
    assert.equal(hexlify(message), "0x" + vector.messageHex);
    assert.equal(
      await registry.getFunction("spendMessageV2")(
        "0x" + vector.outputId,
        "0x" + vector.leafHash,
        vector.recipient,
      ),
      hexlify(message),
    );
    assert.equal(
      await registry.getFunction("rootFormat")("0x" + vector.outputId),
      2n,
    );
    assert.equal(await registry.getFunction("rootFormat")(ZeroHash), 0n);

    const key = ml_dsa65.keygen(
      new Uint8Array(32).fill(vector.syntheticSeedByte),
    );
    assert.equal(
      hashPublicKey(key.publicKey),
      vector.leaves[0]!.publicKeyHashes[0],
    );
    const proof = buildSpendProof({
      outputId: vector.outputId,
      tree,
      leafIndex: 0,
      witness: {
        publicKeys: [key.publicKey],
        signatures: [ml_dsa65.sign(message, key.secretKey)],
      },
    });
    // Both adapters decide on exactly the same proof bytes.
    for (const adapter of [besu, fabric, corda]) {
      await assert.rejects(
        adapter.spend(
          { ...proof, witness: { publicKeys: [], signatures: [] } },
          vector.recipient,
        ),
      );
      assert.equal(
        (await adapter.getOutputStatus(vector.outputId)).unspent,
        true,
      );
    }
    const changed = "0x" + "13".repeat(20);
    const decision = await authority.authorize(proof, vector.recipient);
    const settle = registry.getFunction("spendV2");
    const args = [
      "0x" + vector.outputId,
      "0x" + vector.leafHash,
      vector.siblings.map((hash) => "0x" + hash),
      0,
    ];
    // Exercise the deployed contract even when the transaction sender has RELAYER_ROLE.
    await assert.rejects(
      settle.staticCall(...args, vector.recipient, decision.expiresAt, "0x"),
    );
    await assert.rejects(
      settle.staticCall(
        ...args,
        changed,
        decision.expiresAt,
        decision.signature,
      ),
    );
    assert.equal((await besu.getOutputStatus(vector.outputId)).unspent, true);
    console.log(
      "Missing authorization refused by Fabric, Besu verifier and registry.",
    );

    for (const [id, leaf] of [
      [
        "bb".repeat(32),
        createTimelockLeaf(
          hashPublicKey(key.publicKey),
          Date.now() + 3_600_000,
        ),
      ],
      [
        "cc".repeat(32),
        createHsmAttestedLeaf(hashPublicKey(key.publicKey), "test-slot"),
      ],
    ] as const) {
      const conditions = new MerkleTree([leaf]);
      const bytes = encodeSpendMessage({
        domain: vector.domain,
        outputId: id,
        merkleRoot: conditions.root,
        leafHash: hashScriptLeaf(leaf),
        recipient: vector.recipient,
        value: 1n,
      });
      const rejected = buildSpendProof({
        outputId: id,
        tree: conditions,
        leafIndex: 0,
        witness: {
          publicKeys: [key.publicKey],
          signatures: [ml_dsa65.sign(bytes, key.secretKey)],
          timestamp: Date.now() + 86_400_000,
          hsmAttestation: "unverified-test-evidence",
        },
      });
      for (const adapter of [besu, fabric, corda]) {
        await adapter.createOutputWithId(id, conditions.root, 1n);
        await assert.rejects(
          adapter.spend(rejected, vector.recipient),
          leaf.type === "timelock"
            ? /Timelock not reached/
            : /No verified device attestation/,
        );
        assert.equal((await adapter.getOutputStatus(id)).unspent, true);
      }
      console.log(
        leaf.type + " refused by all three adapters. Output remains unspent.",
      );
    }
    await assert.rejects(
      fabric.spend(proof, changed),
      /signature verification failed/i,
    );
    assert.equal(
      (await fabric.spend(proof, vector.recipient)).value,
      BigInt(vector.value),
    );
    assert.equal(
      (await fabric.getOutputStatus(vector.outputId)).unspent,
      false,
    );
    assert.equal(
      (await corda.spend(proof, vector.recipient)).value,
      BigInt(vector.value),
    );
    assert.equal((await corda.getOutputStatus(vector.outputId)).unspent, false);
    const opening = await provider.getBalance(vector.recipient);
    await assert.rejects(
      besu.spend(proof, "0x" + "13".repeat(20)),
      /signature verification failed/i,
    );
    assert.equal((await besu.getOutputStatus(vector.outputId)).unspent, true);
    const result = await besu.spend(proof, vector.recipient);
    assert.equal(result.value, BigInt(vector.value));
    assert.equal(
      await provider.getBalance(vector.recipient),
      opening + result.value,
    );
    assert.equal((await besu.getOutputStatus(vector.outputId)).unspent, false);
    console.log(
      `v2 root ${tree.root}\nTypeScript and Solidity agree on ${message.length} signing bytes.\nChanged recipient refused. Registry paid ${result.value} wei once.`,
    );
  } finally {
    provider?.destroy();
    evm.kill("SIGTERM");
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
