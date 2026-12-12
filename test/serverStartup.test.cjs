const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const run = async () => {
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pawn-server-startup-"));
  const crashLogPath = path.join(tempDirectory, "crash.log");
  const snapshotPath = path.join(tempDirectory, "pawn-server-state.json");
  const serverPath = path.join(__dirname, "..", "out", "server", "server.js");
  const child = fork(serverPath, ["--node-ipc", "--pawn-crash-log", crashLogPath], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    windowsHide: true,
  });

  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  try {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `Pawn Server exited before startup snapshot (code=${child.exitCode}, signal=${child.signalCode}).\\n${stderr}`
        );
      }
      if (fs.existsSync(snapshotPath)) break;
      await wait(25);
    }

    assert.ok(
      fs.existsSync(snapshotPath),
      `Pawn Server did not write its startup snapshot.\\n${stderr}`
    );

    // Give connection.listen() a chance to fail after the initial snapshot.
    await wait(200);
    assert.equal(
      child.exitCode,
      null,
      `Pawn Server exited after writing its snapshot.\\n${stderr}`
    );
    assert.equal(child.signalCode, null, stderr);

    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
    assert.equal(snapshot.source, "Pawn Language Server");
    assert.equal(snapshot.process.pid, child.pid);
    assert.equal(snapshot.details.analysisCacheEntries, 0);
    assert.equal(snapshot.details.semanticTokenContexts, 0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await Promise.race([
        new Promise((resolve) => child.once("exit", resolve)),
        wait(1000),
      ]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
};

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
