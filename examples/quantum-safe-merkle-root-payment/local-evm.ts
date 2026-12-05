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
} from "../../modules/p2mr/src/index";
import { BesuP2MRAdapter } from "../../modules/protocols/besu/src/p2mr-adapter";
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
    const besu = new BesuP2MRAdapter(relayer, {
      contractAddress: registryAddress,
    });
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
