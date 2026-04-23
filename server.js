const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const express = require("express");
const http = require("http");

const app = express();
const server = http.createServer(app);

const PORT = process.env.PORT || 3000;
const ARDUINO_ROOT = path.resolve(__dirname, "..", "..", "arduino");
const GENERATED_ARDUINO_ROOT = path.join(ARDUINO_ROOT, "_generated");
const ARDUINO_CLI = "arduino-cli";

const FIRMWARE_PROJECTS = {
  "uno-blockly-web-ui": {
    id: "uno-blockly-web-ui",
    label: "UNO Blockly Web UI",
    fqbn: "arduino:avr:uno",
    boardFamily: "uno",
    sketchPath: path.join(ARDUINO_ROOT, "uno-blockly-web-ui"),
    recoveryLabel: "UNO 기본 Blockly 펌웨어 복구",
  },
  "esp32-web-ui-starter": {
    id: "esp32-web-ui-starter",
    label: "ESP32 Blockly Web UI Starter",
    fqbn: "esp32:esp32:esp32",
    boardFamily: "esp32",
    sketchPath: path.join(ARDUINO_ROOT, "esp32-web-ui-starter"),
    recoveryLabel: "ESP32 기본 Blockly 펌웨어 복구",
  },
};

let firmwareTaskRunning = false;

app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, "public"), { index: false }));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "arduino.html"));
});

app.get("/arduino", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "arduino.html"));
});

app.get("/api/firmware/projects", (req, res) => {
  res.json({
    projects: Object.values(FIRMWARE_PROJECTS).map((project) => ({
      id: project.id,
      label: project.label,
      fqbn: project.fqbn,
      boardFamily: project.boardFamily,
      sketchPath: project.sketchPath,
      recoveryLabel: project.recoveryLabel,
    })),
  });
});

app.get("/api/firmware/ports", async (req, res) => {
  try {
    const output = await runArduinoCli(["board", "list", "--format", "json"]);
    const parsed = JSON.parse(output.stdout || "{}");
    const ports = Array.isArray(parsed.detected_ports) ? parsed.detected_ports : [];

    res.json({
      ports: ports.map((entry) => ({
        address: entry.port?.address || "",
        label: entry.port?.label || entry.port?.address || "",
        protocol: entry.port?.protocol || "",
        protocolLabel: entry.port?.protocol_label || "",
        vid: entry.port?.properties?.vid || "",
        pid: entry.port?.properties?.pid || "",
      })),
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post("/api/firmware/compile", async (req, res) => {
  const project = getFirmwareProject(req.body.projectId);
  if (!project) {
    res.status(400).json({ error: "invalid project" });
    return;
  }

  try {
    const sourceCode = String(req.body.sourceCode || "");
    const sketchPath = prepareSketchPath(project, sourceCode);
    const result = await withFirmwareLock(async () => {
      return runArduinoCli(["compile", "--fqbn", project.fqbn, sketchPath], 900000);
    });

    res.json({
      ok: true,
      action: "compile",
      project: project.id,
      fqbn: project.fqbn,
      sketchPath,
      output: result.combined,
    });
  } catch (error) {
    res.status(500).json({ error: error.message, output: error.output || "" });
  }
});

app.post("/api/firmware/upload", async (req, res) => {
  const project = getFirmwareProject(req.body.projectId);
  const port = String(req.body.port || "").trim();

  if (!project) {
    res.status(400).json({ error: "invalid project" });
    return;
  }

  if (!port) {
    res.status(400).json({ error: "missing port" });
    return;
  }

  try {
    const sourceCode = String(req.body.sourceCode || "");
    const sketchPath = prepareSketchPath(project, sourceCode);
    const result = await withFirmwareLock(async () => {
      await runArduinoCli(["compile", "--fqbn", project.fqbn, sketchPath], 900000);
      return runArduinoCli(["upload", "-p", port, "--fqbn", project.fqbn, sketchPath], 900000);
    });

    res.json({
      ok: true,
      action: "upload",
      project: project.id,
      port,
      fqbn: project.fqbn,
      sketchPath,
      output: result.combined,
    });
  } catch (error) {
    res.status(500).json({ error: error.message, output: error.output || "" });
  }
});

app.post("/api/firmware/recover", async (req, res) => {
  const project = getFirmwareProject(req.body.projectId);
  const port = String(req.body.port || "").trim();

  if (!project) {
    res.status(400).json({ error: "invalid project" });
    return;
  }

  if (!port) {
    res.status(400).json({ error: "missing port" });
    return;
  }

  try {
    const result = await withFirmwareLock(async () => {
      await runArduinoCli(["compile", "--fqbn", project.fqbn, project.sketchPath], 900000);
      return runArduinoCli(["upload", "-p", port, "--fqbn", project.fqbn, project.sketchPath], 900000);
    });

    res.json({
      ok: true,
      action: "recover",
      project: project.id,
      port,
      fqbn: project.fqbn,
      recoveryLabel: project.recoveryLabel,
      output: result.combined,
    });
  } catch (error) {
    res.status(500).json({ error: error.message, output: error.output || "" });
  }
});

function getFirmwareProject(projectId) {
  return FIRMWARE_PROJECTS[String(projectId || "")] || null;
}

function prepareSketchPath(project, sourceCode) {
  if (project.id !== "uno-blockly-web-ui") {
    return project.sketchPath;
  }

  const trimmed = sourceCode.trim();
  if (!trimmed) {
    return project.sketchPath;
  }

  return writeGeneratedUnoSketch(trimmed);
}

function writeGeneratedUnoSketch(sourceCode) {
  const sketchDir = path.join(GENERATED_ARDUINO_ROOT, "uno-blockly-upload");
  const sketchFile = path.join(sketchDir, "uno-blockly-upload.ino");
  fs.mkdirSync(sketchDir, { recursive: true });
  fs.writeFileSync(sketchFile, `${sourceCode}\n`, "utf8");
  return sketchDir;
}

function withFirmwareLock(task) {
  if (firmwareTaskRunning) {
    throw new Error("다른 펌웨어 작업이 이미 실행 중입니다.");
  }

  firmwareTaskRunning = true;
  return Promise.resolve()
    .then(task)
    .finally(() => {
      firmwareTaskRunning = false;
    });
}

function runArduinoCli(args, timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    const child = spawn(ARDUINO_CLI, args, {
      cwd: ARDUINO_ROOT,
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) {
        return;
      }
      finished = true;
      child.kill();
      const combined = [stdout, stderr].filter(Boolean).join("\n");
      const error = new Error("arduino-cli command timed out");
      error.output = combined;
      reject(error);
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (error) => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      error.output = [stdout, stderr].filter(Boolean).join("\n");
      reject(error);
    });

    child.on("close", (code) => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      const combined = [stdout, stderr].filter(Boolean).join("\n");
      if (code === 0) {
        resolve({ stdout, stderr, combined });
        return;
      }

      const error = new Error(`arduino-cli exited with code ${code}`);
      error.output = combined;
      reject(error);
    });
  });
}

server.listen(PORT, () => {
  console.log(`AiMakeware server is running on http://localhost:${PORT}`);
});
